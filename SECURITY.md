# Security

## Supported versions

Security fixes go into the newest release. Older releases get no separate backports,
so please check first whether the problem is still there in the newest one. Until the
first release, that is the `main` branch.

## Reporting a vulnerability

Use [private vulnerability reporting](https://github.com/cevdetch/cevarr/security/advisories/new).
If GitHub shows no **Report a vulnerability** button, open an issue that asks for a
private channel, without any details of the problem.

Include the version, how Cevarr runs, the steps to see the problem, and what someone
could do with it. Leave out real passwords and keys.

Reports about these are especially welcome:

- signing in without an account, or keeping a session that should have ended
- a member account that reaches what only an admin may see or change
- files read, written or deleted outside the folders Cevarr was given
- a release, a file name, a feed or an answer from another program that runs code or a
  script
- stored passwords or keys that show up in a page, a log, a backup download or the API

Cevarr is made for a home network, or for a place behind a reverse proxy with HTTPS. The
[README](README.md#security) describes what it protects and what it leaves to the setup.

## Coordinated disclosure

Please keep the details private until a fix is out. The disclosure date is agreed with the
reporter, and an advisory then names the affected versions and the fix. Reporters are
credited unless they prefer not to be.
