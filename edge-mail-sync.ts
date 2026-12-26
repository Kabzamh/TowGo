// 180NEWS mail sync — pulls new mail from the desk's domain mailboxes over
// IMAP into the newsroom inbox (newsroom_mail_messages + newsroom_mail_boxes).
//
// Called from the CMS Mail page through /api/mail-sync (staff session token)
// or from the database with the shared MAIL_SYNC_SECRET bearer so a cron can
// trigger it later. verify_jwt is off because the CMS proxy forwards the
// user's session token; we validate it ourselves below.
//
// Dependency-free on purpose: a minimal IMAP client over Deno.connectTls
// (LOGIN / EXAMINE / UID SEARCH / UID FETCH of headers + first text part).
// The provider's mail host presents its own certificate (the same situation
// as SMTP), so we dial the canonical name behind mail.180news.co.za when a
// reverse record answers, with fixed fallbacks.
import { createClient } from 'npm:@supabase/supabase-js@2'

const MAX_PER_MAILBOX = 30
const MAX_BODY_CHARS = 12_000
const MAX_STORED_BYTES = 500_000
const MAX_LIT_BYTES = 4_000_000

type Seg = { text?: string; bytes?: Uint8Array }

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/** Auth: shared sync secret, or a signed-in staff member (owner/editor). */
async function authorise(req: Request, admin: ReturnType<typeof createClient>): Promise<'secret' | 'staff' | null> {
  const auth = req.headers.get('authorization') || ''
  const secret = Deno.env.get('MAIL_SYNC_SECRET') || ''
  if (secret && (auth === `Bearer ${secret}` || req.headers.get('x-sync-key') === secret)) return 'secret'
  const token = auth.replace(/^Bearer\s+/i, '').trim()
  if (!token) return null
  try {
    const resp = await fetch(`${Deno.env.get('SUPABASE_URL')}/auth/v1/user`, {
      headers: { Authorization: `Bearer ${token}`, apikey: Deno.env.get('SUPABASE_ANON_KEY') || token },
      signal: AbortSignal.timeout(10_000),
    })
    if (!resp.ok) return null
    const user = await resp.json().catch(() => null)
    if (!user || !user.id) return null
    const { data: staff } = await admin
      .from('newsroom_staff')
      .select('role')
      .eq('user_id', user.id)
      .eq('active', true)
      .maybeSingle()
    if (staff && ['owner', 'editor'].includes(String(staff.role))) return 'staff'
  } catch {
    /* fall through */
  }
  return null
}

/** Candidate IMAP hosts: env override, the provider's canonical name from the
    reverse record of mail.180news.co.za, then the two usual names. */
async function imapHosts(): Promise<string[]> {
  const candidates: string[] = []
  const configured = Deno.env.get('IMAP_HOST')
  if (configured) candidates.push(configured)
  try {
    const addrs = await Deno.resolveDns('mail.180news.co.za', 'A')
    if (addrs && addrs[0]) {
      const ptrName = `${addrs[0].split('.').reverse().join('.')}.in-addr.arpa`
      const [ptr] = await Deno.resolveDns(ptrName, 'PTR')
      if (ptr) candidates.push(ptr.replace(/\.$/, ''))
    }
  } catch {
    /* no reverse record — the fixed candidates below cover it */
  }
  candidates.push('s59.registerdomain.net.za', 'mail.180news.co.za')
  return [...new Set(candidates.filter(Boolean))]
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.length
  }
  return out
}

/** Minimal IMAPS client: enough protocol to log in, list UIDs and fetch
    the first text part of a message with its MIME headers. */
class ImapClient {
  private conn!: Deno.TlsConn
  private pending: Uint8Array[] = []
  private pendingLen = 0
  private tagN = 0

  static async connect(host: string): Promise<ImapClient> {
    const c = new ImapClient()
    c.conn = await Deno.connectTls({ hostname: host, port: 993 })
    const greeting = await c.line()
    if (!/^\*\s+(OK|PREAUTH)/i.test(greeting)) throw new Error(`Unexpected IMAP greeting: ${greeting.slice(0, 80)}`)
    return c
  }

  private async fill(): Promise<void> {
    const chunk = new Uint8Array(8192)
    const n = await this.conn.read(chunk)
    if (n === null || n === 0) throw new Error('IMAP connection closed')
    this.pending.push(chunk.subarray(0, n))
    this.pendingLen += n
  }

  /** Bytes up to (excluding) the next LF; CR stripped. */
  private async line(): Promise<string> {
    const chunks: Uint8Array[] = []
    let len = 0
    for (;;) {
      while (this.pendingLen === 0) await this.fill()
      const head = this.pending[0]
      let idx = -1
      for (let i = 0; i < head.length; i++) {
        if (head[i] === 10) {
          idx = i
          break
        }
      }
      if (idx === -1) {
        chunks.push(head)
        len += head.length
        this.pending.shift()
        this.pendingLen -= head.length
        if (len > 65_536) throw new Error('IMAP line too long')
        continue
      }
      let end = idx
      if (end > 0 && head[end - 1] === 13) end--
      chunks.push(head.subarray(0, end))
      const rest = head.subarray(idx + 1)
      if (rest.length) this.pending[0] = rest
      else this.pending.shift()
      this.pendingLen -= idx + 1
      break
    }
    return new TextDecoder().decode(concatBytes(chunks))
  }

  /** Exactly n bytes, keeping at most MAX_STORED_BYTES of them. */
  private async rawBytes(n: number): Promise<Uint8Array> {
    const keep: Uint8Array[] = []
    let kept = 0
    let remaining = n
    while (remaining > 0) {
      while (this.pendingLen === 0) await this.fill()
      const head = this.pending[0]
      const take = Math.min(head.length, remaining)
      if (kept < MAX_STORED_BYTES) {
        const store = Math.min(take, MAX_STORED_BYTES - kept)
        keep.push(head.subarray(0, store))
        kept += store
      }
      if (take === head.length) this.pending.shift()
      else this.pending[0] = head.subarray(take)
      this.pendingLen -= take
      remaining -= take
    }
    return concatBytes(keep)
  }

  /** One protocol response: text segments with inline literals, in order. */
  private async response(): Promise<Seg[]> {
    const segs: Seg[] = []
    let buf = ''
    for (;;) {
      const line = await this.line()
      const m = /\{(\d+)\}$/.exec(line)
      buf += line
      if (!m) {
        segs.push({ text: buf })
        return segs
      }
      segs.push({ text: buf })
      buf = ''
      segs.push({ bytes: await this.rawBytes(Number(m[1])) })
    }
  }

  private async command(cmd: string): Promise<Seg[][]> {
    this.tagN++
    const tag = `a${this.tagN}`
    await this.conn.write(new TextEncoder().encode(`${tag} ${cmd}\r\n`))
    const untagged: Seg[][] = []
    for (;;) {
      const r = await this.response()
      const text = r.find((s) => s.text)?.text || ''
      if (text.startsWith(`${tag} `)) {
        const status = text.split(/\s+/)[1]?.toUpperCase()
        if (status !== 'OK') throw new Error(`IMAP ${status}: ${text.slice(0, 200)}`)
        return untagged
      }
      untagged.push(r)
    }
  }

  async login(user: string, pass: string): Promise<void> {
    const q = (v: string) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    await this.command(`LOGIN ${q(user)} ${q(pass)}`)
  }

  async searchAllUids(): Promise<number[]> {
    const res = await this.command('EXAMINE INBOX')
    void res
    const found = await this.command('UID SEARCH ALL')
    const uids: number[] = []
    for (const r of found) {
      const text = r.find((s) => s.text)?.text || ''
      const m = /^\*\s+SEARCH\b/i.exec(text)
      if (m) for (const n of text.slice(m[0].length).trim().split(/\s+/)) {
        const v = Number(n)
        if (Number.isSafeInteger(v) && v > 0) uids.push(v)
      }
    }
    return uids
  }

  /** [partMime, messageHeaders, partBody] literals for one UID, or null. */
  async fetchMessage(uid: number): Promise<{ uid: number; mime: string; headers: string; body: string } | null> {
    const res = await this.command(
      `UID FETCH ${uid} (UID BODY.PEEK[1.MIME] BODY.PEEK[HEADER.FIELDS (FROM TO CC SUBJECT DATE MESSAGE-ID)] BODY.PEEK[1])`,
    )
    for (const r of res) {
      const text = r.find((s) => s.text)?.text || ''
      if (!/FETCH\s*\(/i.test(text)) continue
      const uidMatch = /\bUID\s+(\d+)\b/.exec(text)
      const literals = r.filter((s) => s.bytes).map((s) => new TextDecoder('utf-8', { fatal: false }).decode(s.bytes!))
      if (!uidMatch || literals.length < 2) return null
      return {
        uid: Number(uidMatch[1]),
        mime: literals[0] || '',
        headers: literals.length > 2 ? literals[1] : '',
        body: literals[literals.length - 1] || '',
      }
    }
    return null
  }

  async logout(): Promise<void> {
    try {
      await this.command('LOGOUT')
    } catch {
      /* best effort */
    }
    try {
      this.conn.close()
    } catch {
      /* already closed */
    }
  }
}

/** RFC 2047 encoded-words (=?utf-8?B?…?= / =?…?Q?…?=) → readable text. */
function decodeWords(value: string): string {
  return value.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_all, cs: string, enc: string, data: string) => {
    try {
      const charset = (cs || 'utf-8').toLowerCase()
      if (enc.toLowerCase() === 'b') {
        const bin = atob(data.replace(/\s+/g, ''))
        const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0))
        return new TextDecoder(charset, { fatal: false }).decode(bytes)
      }
      const bytes: number[] = []
      for (let i = 0; i < data.length; i++) {
        const ch = data[i]
        if (ch === '=') {
          bytes.push(parseInt(data.slice(i + 1, i + 3), 16))
          i += 2
        } else if (ch === '_') bytes.push(0x20)
        else bytes.push(data.charCodeAt(i))
      }
      return new TextDecoder(charset, { fatal: false }).decode(new Uint8Array(bytes))
    } catch {
      return data
    }
  })
}

function parseHeaders(raw: string): Record<string, string> {
  const unfolded = raw.replace(/\r\n/g, '\n').replace(/\n[ \t]+/g, ' ')
  const out: Record<string, string> = {}
  for (const line of unfolded.split('\n')) {
    const idx = line.indexOf(':')
    if (idx < 1) continue
    out[line.slice(0, idx).trim().toLowerCase()] = decodeWords(line.slice(idx + 1).trim())
  }
  return out
}

/** "Name" <a@b> / a@b → { name, email } */
function parseAddress(value: string): { name: string; email: string } {
  const m = /"?([^"<]*)"?\s*<([^>]+)>/.exec(value)
  if (m) return { name: m[1].trim(), email: m[2].trim() }
  return { name: '', email: value.trim().split(',')[0] || value.trim() }
}

/** Quoted-printable → text (=XX bytes, soft breaks). */
function decodeQuotedPrintable(data: string): string {
  const bytes: number[] = []
  let i = 0
  while (i < data.length) {
    const ch = data[i]
    if (ch === '=' && data[i + 1] === '\r' && data[i + 2] === '\n') {
      i += 3
      continue
    }
    if (ch === '=' && data[i + 1] === '\n') {
      i += 2
      continue
    }
    if (ch === '=') {
      const hex = parseInt(data.slice(i + 1, i + 3), 16)
      if (!Number.isNaN(hex)) {
        bytes.push(hex)
        i += 3
        continue
      }
    }
    bytes.push(data.charCodeAt(i) & 0xff)
    i++
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes))
}

function decodeBody(raw: string, mimeHeaders: Record<string, string>): string {
  const encoding = (mimeHeaders['content-transfer-encoding'] || '').toLowerCase().split(';')[0].trim()
  try {
    if (encoding === 'base64') {
      const bin = atob(raw.replace(/\s+/g, ''))
      return new TextDecoder('utf-8', { fatal: false }).decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)))
    }
    if (encoding === 'quoted-printable') return decodeQuotedPrintable(raw)
  } catch {
    /* fall back to raw text below */
  }
  return raw
}

function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h[1-6]|li)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

interface SyncResult {
  imported: number
  uids: number
  fetched: number
  insertError?: string
  error?: string
}

async function syncMailbox(
  admin: ReturnType<typeof createClient>,
  box: { email: string; password: string },
  staffIds: string[],
  hosts: string[],
  seen: Set<string>,
): Promise<SyncResult> {
  let lastError = ''
  for (const host of hosts) {
    let client: ImapClient
    try {
      client = await ImapClient.connect(host)
      await client.login(box.email, box.password)
    } catch (e) {
      lastError = String((e as Error)?.message || e)
      continue // try the next candidate host
    }
    try {
      const allUids = await client.searchAllUids()
      const uids = allUids.slice(-MAX_PER_MAILBOX)
      let imported = 0
      let fetched = 0
      let insertError = ''
      for (const uid of uids) {
        if (seen.has(`${box.email}:${uid}`)) continue
        const msg = await client.fetchMessage(uid)
        if (!msg) continue
        fetched++
        const mime = parseHeaders(msg.mime)
        const headers = parseHeaders(msg.headers)
        let body = decodeBody(msg.body, mime)
        if ((mime['content-type'] || '').toLowerCase().includes('html') || /<\w+[\s>]/.test(body.slice(0, 500))) {
          body = htmlToText(body)
        }
        body = body.slice(0, MAX_BODY_CHARS)
        const from = parseAddress(headers['from'] || '')
        const to = parseAddress(headers['to'] || '')
        const received = headers['date'] ? new Date(headers['date']) : null
        const insert = await admin
          .from('newsroom_mail_messages')
          .insert({
            sender_id: Deno.env.get('SYNC_USER_ID') || staffIds[0],
            sender_name: (from.name || from.email.split('@')[0] || 'Unknown').slice(0, 200),
            sender_email: (from.email || box.email).slice(0, 320),
            to_name: (to.name || to.email || box.email).slice(0, 200),
            to_email: (headers['to'] || box.email).slice(0, 900),
            subject: (headers['subject'] || '(no subject)').slice(0, 990),
            body,
            kind: 'email',
            draft: false,
            attachments: 0,
            ext: {
              mailbox: box.email,
              uid,
              message_id: (headers['message-id'] || '').slice(0, 500),
              received_at: received && Number.isFinite(received.getTime()) ? received.toISOString() : null,
              host,
            },
          })
          .select('id')
          .single()
        if (insert.error || !insert.data) {
          const msg = insert.error?.message || 'insert failed'
          if (!insertError) insertError = msg
          lastError = msg
          continue
        }
        if (staffIds.length) {
          await admin.from('newsroom_mail_boxes').insert(
            staffIds.map((user_id) => ({
              message_id: insert.data.id,
              user_id,
              folder: 'inbox',
              unread: true,
              starred: false,
            })),
          )
        }
        seen.add(`${box.email}:${uid}`)
        imported++
      }
      return { imported, uids: allUids.length, fetched, insertError: insertError || undefined }
    } catch (e) {
      lastError = String((e as Error)?.message || e)
    } finally {
      await client.logout()
    }
  }
  return { imported: 0, uids: 0, fetched: 0, error: lastError || 'No IMAP host reachable' }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return json({})
  try {
    const admin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      { auth: { persistSession: false } },
    )
    const who = await authorise(req, admin)
    if (!who) return json({ ok: false, error: 'Not signed in.' }, 401)

    const { data: boxes, error: boxErr } = await admin
      .from('newsroom_domain_mailboxes')
      .select('email, password')
      .eq('active', true)
      .not('password', 'is', null)
      .neq('password', '')
    if (boxErr) return json({ ok: false, error: boxErr.message, imported: 0 }, 500)
    const mailboxes = (boxes || []) as Array<{ email: string; password: string }>
    if (!mailboxes.length) {
      return json({
        ok: true,
        skipped: true,
        imported: 0,
        errors: [],
        account: { connected: false },
        checked_at: new Date().toISOString(),
      })
    }

    const { data: staff } = await admin.from('newsroom_staff').select('user_id').eq('active', true)
    const allStaff = (staff || []).map((s) => String(s.user_id))
    const hosts = await imapHosts()
    const errors: string[] = []
    const detail: Record<string, unknown>[] = []
    let imported = 0
    for (const box of mailboxes) {
      const seen = new Set<string>()
      const { data: rows } = await admin
        .from('newsroom_mail_messages')
        .select('ext')
        .eq('ext->>mailbox', box.email)
        .not('ext', 'is', null)
      for (const r of rows || []) {
        const uid = (r.ext as { uid?: number } | null)?.uid
        if (uid != null) seen.add(`${box.email}:${uid}`)
      }
      // Each mailbox lands on the desk it forwards to (newsroom@ on the
      // newsroom profile); a mailbox without a forward is shared by all staff.
      let staffIds = allStaff
      try {
        const { data: rcpt, error: rcptErr } = await admin
          .rpc('newsroom_mail_recipients', { p_mailbox: box.email })
        if (!rcptErr && Array.isArray(rcpt) && rcpt.length) staffIds = rcpt.map((v: unknown) => String(v))
      } catch {
        /* fall back to all staff */
      }
      const res = await syncMailbox(admin, box, staffIds, hosts, seen)
      imported += res.imported
      detail.push({ mailbox: box.email, uids: res.uids, fetched: res.fetched, imported: res.imported, error: res.error ?? null, insert_error: res.insertError ?? null })
      if (res.error) errors.push(`${box.email}: ${res.error}`)
    }
    return json({ ok: true, skipped: false, imported, errors, detail, hosts, checked_at: new Date().toISOString() })
  } catch (e) {
    return json({ ok: false, error: String((e as Error)?.message || e), imported: 0 }, 500)
  }
})
