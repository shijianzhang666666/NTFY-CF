# Security

Found a vulnerability? Please email cncnjian@hotmail.com instead of
opening a public issue. Include the affected version and steps to
reproduce; you will get a reply as soon as possible.

Operator notes:

- Set the admin password immediately after deploying; the first visit
  to `/admin` claims it.
- Generate an access token in the admin page; without one, anyone who
  knows a topic name can publish and subscribe.
- Use long random topic names. The topic name is part of the credential.
- The agent token can only publish to its one topic; give that, not the
  access token, to scripts and AI agents.
