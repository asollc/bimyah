import * as React from 'react'
import { render } from '@react-email/components'
import { createClient } from '@supabase/supabase-js'
import { createFileRoute } from '@tanstack/react-router'
import { TEMPLATES } from '@/lib/email-templates/registry'
import { sendEmailDirect } from '@/lib/email/send-direct'
import { checkRateLimit } from '@/lib/server/rateLimit'

const SITE_NAME = "bimyahcards"
const FROM_DOMAIN = "playbimyah.com"
const TEMPLATE_NAME = "whitelist"

function generateToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('')
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 254
}

export const Route = createFileRoute("/api/public/send-whitelist-email")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
        const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
        if (!supabaseUrl || !supabaseServiceKey) {
          return Response.json({ error: 'Server configuration error' }, { status: 500 })
        }

        let recipientEmail: string
        try {
          const body = await request.json()
          recipientEmail = String(body.email ?? '').trim().toLowerCase()
        } catch {
          return Response.json({ error: 'Invalid JSON' }, { status: 400 })
        }

        if (!isValidEmail(recipientEmail)) {
          return Response.json({ error: 'Invalid email' }, { status: 400 })
        }

        const supabase = createClient(supabaseUrl, supabaseServiceKey)
        const messageId = crypto.randomUUID()

        // Audit M17/M31: this route used to mail any address an
        // unauthenticated caller named. It now only serves the
        // signup it exists for, answers uniformly so suppression
        // and eligibility cannot be probed, and is rate limited
        // per IP and per address.
        const uniform = () => Response.json({ success: true })
        // Only cf-connecting-ip is proxy-set (audit 2026-12-25
        // #177); x-forwarded-for is caller-spoofable.
        const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
        if (!(await checkRateLimit(`whitelist-ip:${ip}`, 10, 3600))) {
          return uniform()
        }

        // Eligible when the caller holds a session for this exact
        // address, or an account with this address was created in
        // the last 30 minutes (signup awaiting email confirmation
        // has no session yet).
        let eligible = false
        const authHeader = request.headers.get('authorization') ?? ''
        if (authHeader.startsWith('Bearer ')) {
          const { data: me } = await supabase.auth.getUser(
            authHeader.slice('Bearer '.length),
          )
          eligible = me?.user?.email?.toLowerCase() === recipientEmail
        }
        if (!eligible) {
          const cutoff = Date.now() - 30 * 60 * 1000
          for (let page = 1; page <= 5 && !eligible; page++) {
            const { data: listed } = await supabase.auth.admin.listUsers({
              page,
              perPage: 200,
            })
            const users = listed?.users ?? []
            eligible = users.some(
              (u) =>
                u.email?.toLowerCase() === recipientEmail &&
                new Date(u.created_at).getTime() >= cutoff,
            )
            if (users.length < 200) break
          }
        }
        if (!eligible) return uniform()

        // Once per address per week, whatever the caller does.
        const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
        const { data: priorSend } = await supabase
          .from('email_send_log')
          .select('id')
          .eq('template_name', TEMPLATE_NAME)
          .eq('recipient_email', recipientEmail)
          .eq('status', 'sent')
          .gte('created_at', weekAgo)
          .limit(1)
          .maybeSingle()
        if (priorSend) return uniform()

        // Suppression check, fail-closed, uniform answer.
        const { data: suppressed, error: suppressedErr } = await supabase
          .from('suppressed_emails')
          .select('id')
          .eq('email', recipientEmail)
          .maybeSingle()

        if (suppressedErr || suppressed) {
          return uniform()
        }

        // Unsubscribe token (get or create)
        let unsubscribeToken: string
        const { data: existingToken } = await supabase
          .from('email_unsubscribe_tokens')
          .select('token, used_at')
          .eq('email', recipientEmail)
          .maybeSingle()

        if (existingToken && !existingToken.used_at) {
          unsubscribeToken = existingToken.token
        } else if (!existingToken) {
          unsubscribeToken = generateToken()
          await supabase
            .from('email_unsubscribe_tokens')
            .upsert(
              { token: unsubscribeToken, email: recipientEmail },
              { onConflict: 'email', ignoreDuplicates: true }
            )
          const { data: storedToken } = await supabase
            .from('email_unsubscribe_tokens')
            .select('token')
            .eq('email', recipientEmail)
            .maybeSingle()
          if (!storedToken) {
            return Response.json({ error: 'Failed to prepare email' }, { status: 500 })
          }
          unsubscribeToken = storedToken.token
        } else {
          return uniform()
        }

        // Recheck the account still exists after token mint
        // (audit 2026-12-25 #161): a just-deleted account must not
        // leave a live unsubscribe token or receive the mail.
        const { data: stillThere } = await supabase.rpc(
          'lookup_user_by_email' as never,
          { _email: recipientEmail } as never,
        )
        if (!stillThere || (stillThere as unknown[]).length === 0) {
          await supabase
            .from('email_unsubscribe_tokens')
            .delete()
            .eq('email', recipientEmail)
          return uniform()
        }

        const template = TEMPLATES[TEMPLATE_NAME]
        if (!template) {
          return Response.json({ error: 'Template missing' }, { status: 500 })
        }

        const element = React.createElement(template.component, {})
        const html = await render(element)
        const plainText = await render(element, { plainText: true })
        const resolvedSubject =
          typeof template.subject === 'function' ? template.subject({}) : template.subject

        await supabase.from('email_send_log').insert({
          message_id: messageId,
          template_name: TEMPLATE_NAME,
          recipient_email: recipientEmail,
          status: 'pending',
        })

        // Send immediately (no queue; Ronya's call, 2026-10-24).
        const sent = await sendEmailDirect({
          message_id: messageId,
          to: recipientEmail,
          from: `${SITE_NAME} <noreply@${FROM_DOMAIN}>`,
          subject: resolvedSubject,
          html,
          text: plainText,
          idempotency_key: `whitelist-${recipientEmail}-${new Date().toISOString().slice(0, 10)}`,
          unsubscribe_token: unsubscribeToken,
          actor_id: 'whitelist-signup',
          template_name: TEMPLATE_NAME,
        })

        // Uniform even on failure: eligibility must not be probeable.
        void sent

        return uniform()
      },
    },
  },
})
