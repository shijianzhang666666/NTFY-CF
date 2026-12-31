# Changelog

## 1.0.0 — 2026-12-31

- First public release.
- ntfy-compatible publish/subscribe on Cloudflare Workers + Durable
  Objects: WebSocket/JSON/SSE/raw, multi-topic, poll/since, filters,
  delayed delivery, actions, click, icon, attachment URL, Markdown.
- iOS instant delivery via upstream poll_request wake-up.
- Admin page: admin password, hashed access/agent tokens, anti-abuse
  limits, publish pause, blocked topics, daily counters.
- RFC 2047 encoded-word decoding for non-ASCII titles.
