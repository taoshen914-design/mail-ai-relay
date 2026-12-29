# mail-ai-relay

A small Google Apps Script template that answers your personal email with
the Gemini API free tier while you are away — and knows what it cannot do.

- **Text questions** from allowlisted senders get a Gemini-generated reply,
  signed with the real model name so recipients know an AI answered.
- **File-producing requests** (video, document, image, poster, spreadsheet…)
  are detected with plain keyword rules *before* any model call and
  forwarded to a relay address you choose — another agent, a teammate, or
  your own second mailbox — instead of being faked by a text model.
- **Everything else is skipped**: the mailbox owner, no-reply and
  notification senders, bulk mail (`List-Unsubscribe`, `Auto-Submitted`,
  `Precedence: bulk`), anyone not on the allowlist, and the script's own
  relay forwards, so it can never reply to itself in a loop.

It is built to fail safely and cheaply:

- The API key lives only in Script Properties, never in code.
- An empty allowlist answers nobody (fail closed).
- A `START_AFTER` guard means switching it on never auto-replies to an old
  unread backlog.
- Each run caps how many threads it touches, an empty inbox spends zero
  model tokens, and the first auth/model/quota error stops the whole run
  instead of retrying thread by thread and burning quota.
- A message is marked processed only after its reply or forward actually
  succeeded, so failures stay eligible and later messages in the same
  thread still get answered.

## Setup

1. Get a free Gemini API key from
   [Google AI Studio](https://aistudio.google.com/apikey).
2. Create a project at [script.google.com](https://script.google.com) and
   paste in [`src/Code.gs`](src/Code.gs).
3. In **Project Settings → Script Properties**, add:

   | Property | Required | Meaning |
   |---|---|---|
   | `GEMINI_API_KEY` | yes | Your AI Studio key. Never commit it anywhere. |
   | `ALLOWLIST_ADDRESSES` | one of the two | Comma-separated exact sender addresses. Preferred. |
   | `ALLOWLIST_DOMAINS` | one of the two | Comma-separated domains. Wider: any stranger on that domain matches. |
   | `RELAY_ADDRESS` | no | Where file requests are forwarded. Unset = text fallback reply. |
   | `MODEL` | no | Gemini model id, default `gemini-3.5-flash-lite`. Check the id is current before first run; retired models fail. |
   | `MODEL_DISPLAY_NAME` | no | Signature name, default `Gemini 3.5 Flash-Lite`. Keep in sync with `MODEL`. |
   | `MAX_THREADS_PER_RUN` | no | Default `5`. |
   | `START_AFTER` | strongly recommended | ISO date/time; only newer mail is eligible. Set it to the moment you deploy. |
   | `DRY_RUN` | no | `true` logs decisions without sending. Use it for the first day. |

4. Run `autoReplyWithGemini` once from the editor and approve the consent
   screen. It should only ask for Gmail access and external fetch (for the
   Gemini API). Broader scopes than that are a reason to stop and check.
5. Send yourself one test mail from an allowlisted address, run the
   function again, and check both the execution log and the reply that
   actually arrived. A clean log alone does not prove delivery.
6. Add **one** time-driven trigger for `autoReplyWithGemini` (Triggers →
   Add Trigger). Every 5 minutes is a good starting point: 288 scans/day.
   Turn on failure notifications, and delete duplicate triggers if you
   created any while experimenting — two triggers can double-reply.

## What it costs (three separate meters)

- **Apps Script** runtime and Gmail operations: scanning an empty inbox
  spends a little of this and nothing else. A shorter interval buys lower
  latency with more trigger runtime. See
  [Apps Script quotas](https://developers.google.com/apps-script/guides/services/quotas)
  for the column that matches your account.
- **Gemini API** requests and tokens: spent only when a reply is actually
  generated. Keyword routing and filtering cost no model tokens. The free
  tier is a quota, not unlimited use — when it runs out, replies stop
  until it resets, and the script logs that instead of retrying every scan.
  Everything sharing the same key/project draws from the same pool, so
  count your other tools against it too. Check your own project's limits
  in AI Studio rather than trusting numbers in any README, including this
  one.
- **The relay**, whatever it is: only wakes when a file request is
  forwarded.

## Safety notes

- Prefer exact addresses on the allowlist. A whole personal-mail domain
  (for example `gmail.com`) also matches strangers and spam from that
  domain. Use domains only if you understand and accept that scope.
- Mail content is sent to the Gemini API to generate replies. Do not
  allowlist senders whose mail you would not send to a third-party API.
- The relay forward includes the original sender, subject, and body so the
  relay can deliver the result. Only relay to an address you trust.
- A text model cannot generate files. If your relay needs a human approval
  step before sending attachments, the acknowledgement reply is the text
  fallback — recipients are told the request was relayed, not left waiting
  in silence.
- Replies are signed with the model name on purpose. Do not change the
  signature to another product's name; recipients deserve to know an AI
  answered.

## Tests

The routing/filter logic is pure and unit-tested with Node (no Apps Script
services involved):

```sh
node test/routing.test.js
```

## Roadmap / ideas

- Per-sender rate limiting and a daily reply cap.
- Optional plain-text acknowledgement mode (no model call) for senders who
  only need a receipt.
- Structured log sheet for reviewing skip/reply/relay decisions.
- More file-request keyword languages.

Issues and pull requests are welcome. If you change routing rules, add a
test case in `test/routing.test.js` with the change.

## License

[MIT](LICENSE)

---

## 中文说明

mail-ai-relay 是一个 Google Apps Script 模板：你不在时，它用 Gemini API
免费额度自动回复你个人邮箱里白名单发件人的文字问题，回复会署真实模型名，
让对方知道是 AI 回的。

- 需要生成文件（视频、文档、图片、海报、表格等）的请求，会先用关键词
  规则识别（不花模型额度），转发到你指定的中转地址处理，而不是让文字
  模型硬答。
- 本人、no-reply/通知类发件人、群发邮件、不在白名单的人、以及它自己
  转发的邮件，一律跳过，不会自己回复自己形成死循环。
- 密钥只放在 Script Properties 里，代码里没有任何个人信息。白名单为空
  时谁都不回（默认关闭）。`START_AFTER` 可以防止一启用就回复一堆旧未读
  邮件。每轮处理线程数有上限，收件箱为空时不花模型额度，遇到鉴权/模型/
  额度错误整轮立即停止，不会逐封重试烧额度。

使用方法：去 [AI Studio](https://aistudio.google.com/apikey) 拿免费密钥，
在 [script.google.com](https://script.google.com) 新建项目粘贴
`src/Code.gs`，按上面表格填 Script Properties，先手动运行一次并授权，
用白名单邮箱发一封测试邮件确认收到回复，最后加一个每 5 分钟的时间触发器
（只加一个，重复触发器可能重复回复）。建议第一天先开 `DRY_RUN=true`
只看日志不发送。

费用分三块：Apps Script 运行额度（扫空收件箱只花这个）、Gemini API
额度（只有真生成回复才花，免费档是限额不是无限，同一密钥的其他工具
共用一个池子）、中转方（只有转发文件请求时才启动）。具体限额以你自己
AI Studio 项目页显示为准。

安全提醒：白名单优先填具体邮箱地址，填整个域名意味着该域名下任何陌生人
都能触发回复；邮件内容会发给 Gemini API 生成回复，敏感发件人不要加白
名单；中转地址会收到原邮件全文，只填你信任的地址。
