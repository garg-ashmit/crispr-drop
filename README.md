# Campus Drop

Send a file straight from one device to another on campus: a lab report to a friend, photos from a phone to a laptop. Open the page on both devices, enter a 6-digit code or scan a QR code, choose the file. It goes from browser to browser, encrypted, and is never stored on the server.

![Two paired people on a laptop, and the question on the phone of the receiver: who sends what, and how large](docs/live-drop.png)

**The part that sends the files is [PairDrop](https://github.com/schlagmichdoch/PairDrop)** by schlagmichdoch and contributors. PairDrop is made for a home network and has no accounts. This project puts it behind a sign-in and adds what a campus with many strangers on one network needs.

## What is PairDrop, and what is ours

| | Folder | |
|---|---|---|
| PairDrop v1.11.5, unchanged | `pairdrop/upstream/` | finds the other device, connects the two browsers (WebRTC), sends the files |
| Our changes to PairDrop | `pairdrop/apply.mjs`, `pairdrop/overlay/` | real names that cannot be edited, nothing is accepted by itself, all file names and sizes before accepting, no preview picture, a line that says whether the connection is direct, our colours |
| Our own app, "the gate" | `src/` | sign-in, rules, checks on every message, log, reports, blocks |

Each change is one step in `apply.mjs`. If a new PairDrop release changes a line that one of our protections depends on, the build stops and names it. The full list is in [`pairdrop/NOTICE.txt`](pairdrop/NOTICE.txt).

## How it works

```
browser ──► the gate :3000 ──► PairDrop :3000     introduces the two browsers to each other
                  └──► PostgreSQL                 sessions, rules, log, reports
browser ◄══════════════════► browser              the file itself
```

- **Nobody sees strangers.** PairDrop shows everybody who has the same network address, and on a campus that can be thousands of people. The gate gives PairDrop a secret value per account instead of the address and does not open that common room at all. Every new pairing needs a code or QR code.
- **You see who it is.** The name comes from the account. Every file must be accepted, after its name and size are shown.
- **Every message is checked.** PairDrop trusts its clients. The gate rebuilds each message from known fields and refuses the rest.
- **Moderation without looking into files.** Nobody can look into a transfer, and we do not claim to. Instead there are rules with a tick, a log of who was connected with whom and when (30 days, no file names), "Report this person", and moderators with a second factor who can block somebody.
- **No foreign servers.** PairDrop's default asks a Google server for help with the connection; here that is off.

## Try it on a laptop

You need Docker or podman.

```sh
scripts/laptop.sh           # builds and starts everything, then open http://localhost:18600
scripts/laptop.sh wipe      # away with it, data included
```

The login is a stand-in where anybody can be anybody. Sign in with a made-up user id and these claims:

| | User | Claims |
|---|---|---|
| First person | `00000000-0000-4000-8000-000000000001` | `{"name":"Asha Verma","email":"asha@example.org","email_verified":true,"roles":["student"]}` |
| Second person, in a private window | `00000000-0000-4000-8000-000000000002` | `{"name":"Bilal Khan","email":"bilal@example.org","email_verified":true,"roles":["student"]}` |
| Moderator | `00000000-0000-4000-8000-000000000003` | `{"name":"Meera Rao","roles":["moderator"],"acr":"urn:crisper:mfa"}` |

If port 8181 is taken: `LOGIN_PORT=8182 scripts/laptop.sh`.

## Tests

```sh
npm ci
scripts/test-env.sh run                     # everything, against real, throwaway services (needs podman)
node scripts/browser-check.mjs http://localhost:18600 /tmp/pictures      # real Chrome sessions against the running copy
```

A push runs the short checks. The long ones are started by hand in GitHub Actions: the installation on an empty machine, two copies of the app, 1 GB between two browsers, 900 people at once, backup and restore, crashes.

## What is not done

- It has not run for real users yet.
- **Not tested:** real phones, Safari, Firefox, and a real campus Wi-Fi. Some Wi-Fi networks do not let devices talk to each other; then Live Drop says "BLOCKED" and cannot work without a relay, which is not set up. `node scripts/wifi-test.mjs` measures it.
- PairDrop keeps a received file in the memory of the browser. 1 GB works on a laptop, not on a small phone.
- The gate cannot see or stop a direct connection that already exists; it tells the other page to close it. A changed browser can ignore that.
- A short text message from a paired person is shown at once, without asking.
- **Stored drops** (upload now, download later, with a virus scanner) are written and tested, but switched off: their installation on a server is not finished.
- The login server ("Crispr One") and the message system are separate projects. The tests use stand-ins for the login.

How to install and run it: [`RUNBOOK.txt`](RUNBOOK.txt). How to report a security problem: [`SECURITY.md`](SECURITY.md).

## Who made it

A project by [garg-ashmit](https://github.com/garg-ashmit) for the student club CRISPR, built on [PairDrop](https://github.com/schlagmichdoch/PairDrop) by schlagmichdoch and contributors, which itself is based on Snapdrop. The hard part, sending files between two browsers, is their work.

## Licence

[GNU General Public License 3.0](LICENSE), the licence of PairDrop. No warranty. Two exceptions: the logo belongs to the student club CRISPR, all rights reserved, and the font Montserrat keeps its own licence, the SIL Open Font License. See [NOTICE](NOTICE) and [`pairdrop/NOTICE.txt`](pairdrop/NOTICE.txt).
