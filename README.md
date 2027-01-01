# NTFY-CF

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/shijianzhang666666/NTFY-CF)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-orange.svg)](https://workers.cloudflare.com/)

An ntfy-compatible push relay that runs entirely on Cloudflare Workers +
Durable Objects. No server to maintain, global anycast edge, free-tier
friendly, with an admin page for tokens and anti-abuse limits, and iOS
instant delivery through the ntfy.sh upstream wake-up mechanism.

[中文说明](#中文说明)

## Why

Self-hosting ntfy normally means running a server. NTFY-CF is one Worker
plus one Durable Object per topic (SQLite-backed, WebSocket hibernation,
so idle connections cost nothing). The official ntfy Android/iOS apps
work against it unmodified.

- Publish/subscribe: `POST /<topic>`, JSON publish, `GET /<topic>/publish`,
  subscribe via WebSocket, JSON stream, SSE or raw, multi-topic,
  `poll=1`, `since=`, filters, delayed delivery, actions, click, icon,
  external attachment URL, Markdown.
- iOS: upstream `poll_request` wake-up. Only the SHA-256 of the topic
  URL and the message id go to ntfy.sh; content is fetched from your
  server.
- Admin page at `/admin`: set the admin password on first visit, then
  generate/reset the access token and a scoped agent token (publish-only,
  single topic), tune rate limits, cache size/TTL, pause publishing,
  block topics, see daily counters. Tokens are stored hashed and shown
  once.
- Anti-abuse built in: per-topic and per-IP rate limits, auth-failure
  limiting, message size cap, minimum topic length.
- Messages cached per topic (default 100 messages / 24 hours).

Not included: attachment uploads, email/phone forwarding, user
accounts, the full ntfy web app.

## Deploy

```sh
git clone https://github.com/shijianzhang666666/NTFY-CF.git
cd NTFY-CF
npx wrangler deploy
```

Then open `https://<your-worker>.workers.dev/admin`, set the admin
password, and generate an access token. For a custom domain, uncomment
the `routes` block in `wrangler.toml` and redeploy.

Optional secrets (keep working alongside admin-set values):
`ACCESS_TOKEN`, `AGENT_TOKEN` + `AGENT_TOPIC`, `ADMIN_TOKEN`,
`UPSTREAM_ACCESS_TOKEN`. Set `UPSTREAM_BASE_URL=""` to disable iOS
upstream wake-ups.

## Use

Install the ntfy app ([App Store](https://apps.apple.com/us/app/ntfy/id1625396347) / [Google Play](https://play.google.com/store/apps/details?id=io.heckel.ntfy) / [F-Droid](https://f-droid.org/packages/io.heckel.ntfy/)). Subscribe with
your server URL and a long random topic name. If an access token is set,
add it in the app under Settings → Manage users (username anything,
password = token).

```sh
curl -H "Authorization: Bearer <token>" -d "hello" \
  https://ntfy.example.com/your-random-topic

curl -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"topic":"your-random-topic","title":"中文标题","message":"hi","priority":4}' \
  https://ntfy.example.com/
```

Android: enable instant delivery in the app and exempt it from battery
optimization. iOS: instant via upstream wake-up; if the phone cannot
reach your server it shows a generic "New message" and fetches on open.

## Troubleshooting

- App says "WebSocket not supported": usually authentication. Check the
  app user is bound to this server (Settings → Manage users) and the
  password is the access token. If the user shows "not used by any
  topic", delete it and re-add the user, then re-add the subscription.
- After generating a new token in `/admin`, update it everywhere:
  the app user password and any publisher (mail client, scripts).

## Tests

```sh
npm test                          # unit tests
npx wrangler dev --local          # then, in another shell:
node test/protocol.mjs            # protocol smoke test
```

## Author

SoleDream — cncnjian@hotmail.com — https://dev.cloudtab.app/
(maker of Lumen - CloudTab and Lumen Mail)

## License

Copyright (C) 2026 SoleDream. AGPL-3.0-or-later; see [LICENSE](LICENSE).
If you run a modified version as a network service, AGPL requires
offering its source to your users.

---

## 中文说明

NTFY-CF 是兼容 ntfy 协议的推送中转，完全跑在 Cloudflare Workers +
Durable Objects 上，不用自己养服务器，全球边缘就近接入，免费额度够
个人用。带后台设置页（密钥、限流、封禁、统计），iOS 通过上游唤醒
实现即时推送，消息内容只留在你的服务器。

部署：

```sh
git clone https://github.com/shijianzhang666666/NTFY-CF.git
cd NTFY-CF
npx wrangler deploy
```

部署后打开 `https://<你的-worker>.workers.dev/admin`，首次设置管理员
密码，在后台生成主密钥（发布+订阅）和受限密钥（只能往指定主题发，
适合给 AI/脚本用）。自定义域名改 `wrangler.toml` 里的 `routes`。

使用：装 ntfy App（[App Store](https://apps.apple.com/us/app/ntfy/id1625396347) / [Google Play](https://play.google.com/store/apps/details?id=io.heckel.ntfy) / [F-Droid](https://f-droid.org/packages/io.heckel.ntfy/)），订阅时服务器填你的域名，主题用一长串随机字符；
设了主密钥的话，在 App 设置 → 管理用户里加用户，用户名随便填、
密码填主密钥。安卓开即时投递并关电池优化。

故障排查：App 报「WebSocket 不受支持」多半是鉴权问题。检查 App
用户绑定的服务器和密码（主密钥）；用户显示「未在任何主题使用」时
删掉重建用户，再重新添加订阅。后台换新密钥后，App 和发布端都要同步换。

作者：SoleDream（cncnjian@hotmail.com，https://dev.cloudtab.app/）。
许可证：AGPL-3.0-or-later，改版对外提供服务需向用户提供源码。
