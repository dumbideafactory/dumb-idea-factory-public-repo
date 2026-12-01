# Security

## Report a problem privately

Report a security problem through GitHub's private vulnerability reporting:
[report a vulnerability](https://github.com/dumbideafactory/dumb-idea-factory-public-repo/security/advisories/new), or open the **Security** tab of the
repository and choose **Report a vulnerability**. Only the maintainers see the report. Please do not open a public issue, pull request or discussion
about it.

Say what you found, where, and how to reproduce it. Leave out real keys and real people's
data: describe them instead.

Maintainers: private vulnerability reporting must be switched on in the repository's
settings (Code security). A copy of this repository needs it switched on too.

## Never post these in public

Never post keys, logs, status output or preview links in an issue, a pull request, a commit
or a discussion. That holds for your own as well. Status output and logs can hold positions,
device ids, times and settings. A preview link shows a run before it is public. If one of them
was posted by mistake, report it privately at once, and change the key or let the link run
out.

## What is in scope

- The server in `server/`: the key gate, the operator endpoint and its key, the upload
  endpoint, rate limits, hourly caps, and the way errors and logs keep secrets out.
- The tracker's privacy rules: anything that lets the public see more than the rules in
  [CONTRIBUTING.md](CONTRIBUTING.md) allow, such as a position before the start or after the
  finish, a device id, a full name, or a hidden page.
- The tracker page in `server/public/track/`: script injection, framing of the operator page,
  and its Content-Security-Policy.
- The app in `app/`: how it stores and sends the position, the keys built into it, and the
  links it opens.
- The tools in `server/scripts/` and `tools/`.
- A key, a personal detail or a real run's data found anywhere in this repository or its
  history.

## What is not in scope

- The data providers' own services, and the hosting a team chooses.
- Problems that need a key the attacker already holds, such as a stolen operator key.
- Floods of requests that only cost the attacker's own bandwidth.
- Problems in a package we depend on. Report them to that package. Tell us too, if we need to
  update it.

## If you run a server

Keep every key in your host's settings, never in the code. If a key may have leaked, make a
new one and replace the old one: `API_ACCESS_KEY`, `TRACK_ADMIN_KEY`, `TRACK_INGEST_KEY` and
every provider key. `server/.env.example` says what each one does.
