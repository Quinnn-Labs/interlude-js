import { InterludeError } from "./errors"
import { requestAs, segment } from "./http"

export interface SendEmailOptions {
  /** The recipient: one of your project's users, by ID... */
  toUserId?: string
  /** ...or by their email address. Either way they must have verified it. */
  to?: string
  subject: string
  html?: string
  text?: string
  /** Where replies go. The sender reads as your project's name. */
  replyTo?: string
}

export interface SentEmail {
  toUserId: string
  to: string
  sentAt: string
}

/**
 * Email to your project's own users, from your server with the API key
 * (ADR-0046): welcome messages, receipts, notifications. Only users who have
 * verified their address can be emailed, and each send counts against your
 * plan's monthly allowance (`email_limit_reached` when it is spent).
 * Verification and password-reset codes are sent by Interlude and do not count.
 */
export class EmailsClient {
  readonly #baseUrl: string
  readonly #projectId: string
  readonly #apiKey?: string

  constructor(baseUrl: string, projectId: string, apiKey: string | undefined) {
    this.#baseUrl = baseUrl
    this.#projectId = projectId
    this.#apiKey = apiKey
  }

  /**
   * ```ts
   * await interlude.emails.send({
   *   toUserId: order.user_id,
   *   subject: "Your order shipped",
   *   html: `<p>Order ${order.id} is on its way.</p>`,
   * })
   * ```
   */
  async send(options: SendEmailOptions): Promise<SentEmail> {
    if (!this.#apiKey) {
      throw new InterludeError("sending email needs the secret API key, on your server", "email_service_only", 0)
    }
    const { data } = await requestAs<{ to_user_id: string; to: string; sent_at: string }>(
      { apiKey: this.#apiKey },
      this.#baseUrl,
      `/projects/${segment(this.#projectId)}/emails`,
      {
        method: "POST",
        body: {
          to_user_id: options.toUserId, to: options.to, subject: options.subject,
          html: options.html, text: options.text, reply_to: options.replyTo,
        },
      }
    )
    return { toUserId: data.to_user_id, to: data.to, sentAt: data.sent_at }
  }
}
