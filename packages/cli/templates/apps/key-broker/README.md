# Key Broker

A small Cloudflare Worker that holds the age keys your project's secrets are
encrypted to, so that no laptop and no CI secret holds one.

A sops file is encrypted once, with a data key, and keeps that data key once per
recipient, encrypted to each. Opening the file has meant having a recipient's
private key on the machine. With a broker, the recipient's private key is
generated inside a Durable Object and never leaves it. `zbc` sends the broker
the file's encrypted data keys and gets the data key back, for a caller the
broker can name:

- **a person**, signed in through Cloudflare Access;
- **a GitHub Actions run**, by the OIDC token GitHub mints for that run, matched
  against rules you write (`this repository, on main, may use the production key`).

Every unwrap is a line in a log: who, when, which key.

## What it protects, and what it does not

It removes the long-lived secret from the places it is most often lost: a key
file on a laptop, and `SOPS_AGE_KEY` in a repository's Actions secrets.

It does not change these, and you should decide with them in view:

- **The Cloudflare account is the boundary.** Anyone who can deploy a Worker to
  this account can replace the broker with code that returns its keys. That
  includes any API token with Workers Scripts write on the account. Since
  September 2026 Cloudflare can limit a token to one Worker. Give other Workers'
  deploys such a token as a guard against mistakes, but do not count it as a
  wall: it reaches past its own Worker for whoever holds it. Where that matters,
  deploy the broker to an account of its own that nothing else holds a token for.
- **A read is a read.** Someone who opened a file holds its data key until the
  file is re-encrypted. Removing them from the sign-in policy stops the next
  unwrap. Rotate the secrets they saw.
- **The broker is in the path of every apply.** If it is down you cannot
  decrypt the token that would redeploy it. Keep one age key offline (step 6).

## Setting it up

`zbc add key-broker` copies this package to `packages/key-broker/` and prints an
instance file. Then, in order:

### 1. A hostname

People sign in on a hostname of yours. Add it to `packages/key-broker/wrangler.jsonc`:

```jsonc
"routes": [{ "pattern": "keys.example.com", "custom_domain": true }]
```

### 2. The Access application, and the bypass for runs

Two instances of `cloudflare-access`. The first is who may sign in. The second
bypasses Access on `/ci`, because a GitHub Actions run cannot sign in: the
Worker verifies the run's own token on that path, as it verifies every request
on every path.

```ts
// packages/infra/environments/production/key-broker-access.ts
import { cloudflareAccessModule } from '../../modules/cloudflare-access'

export default cloudflareAccessModule.instance({
  name: 'key-broker-access',
  config: {
    accountId: '<cloudflare account id>',
    apiToken: { secret: 'CLOUDFLARE_API_TOKEN' },
    teamDomain: 'yourteam.cloudflareaccess.com',
    name: 'Key broker',
    domain: 'keys.example.com',
    emails: ['you@example.com'],
    sessionDuration: '8h',
  },
})
```

```ts
// packages/infra/environments/production/key-broker-ci.ts
import { cloudflareAccessModule } from '../../modules/cloudflare-access'

export default cloudflareAccessModule.instance({
  name: 'key-broker-ci',
  config: {
    accountId: '<cloudflare account id>',
    apiToken: { secret: 'CLOUDFLARE_API_TOKEN' },
    teamDomain: 'yourteam.cloudflareaccess.com',
    name: 'Key broker (CI)',
    domain: 'keys.example.com/ci',
    bypass: true,
  },
})
```

`sessionDuration` is how long a sign-in lasts before `zbc` opens the browser
again.

### 3. The Worker

```ts
// packages/infra/environments/production/key-broker.ts
import { cloudflareModule } from '../../modules/cloudflare'
import keyBrokerAccess from './key-broker-access'

export default cloudflareModule.instance({
  name: 'key-broker',
  imports: [keyBrokerAccess],
  config: {
    workdir: 'packages/key-broker',
    accountId: '<cloudflare account id>',
    workerName: 'myproject-key-broker',
    workerVars: [
      { name: 'ACCESS_TEAM_DOMAIN', from: 'key-broker-access', output: 'teamDomain' },
      { name: 'ACCESS_AUD', from: 'key-broker-access', output: 'aud' },
      { name: 'GITHUB_AUDIENCE', value: 'https://keys.example.com' },
      {
        name: 'GITHUB_ALLOW',
        value: JSON.stringify([
          {
            claims: { repository: 'your-org/your-repo', ref: 'refs/heads/main' },
            keys: ['myproject-production', 'myproject-preview'],
          },
          { claims: { repository: 'your-org/your-repo' }, keys: ['myproject-preview'] },
        ]),
      },
    ],
  },
})
```

A rule admits a run when every claim in it matches the run's token (`*` matches
any run of characters), and the first rule that matches decides which keys the
run may use. Order them narrowest first. Every rule must name a `repository` or
a `repository_owner` exactly: GitHub signs tokens for every repository on
github.com with the same key, and a rule without one would admit them all. The
claims are GitHub's: `repository`, `ref`, `environment`, `workflow_ref`,
`event_name` and the rest of the OIDC token.

Apply it with the age key you still have: `zbc apply production key-broker`.

### 4. Keys, and their recipients

Add the broker to `zbc.config.ts`:

```ts
export default defineConfig({
  project: 'myproject',
  environments: ['production', 'preview'],
  keyBroker: { url: 'https://keys.example.com' },
})
```

Create a key per environment and put each recipient in `.sops.yaml`:

```sh
zbc secret broker create-key myproject-production   # prints age1…
zbc secret broker create-key myproject-preview
```

A key's name is the broker's own label for it. It is what a `GITHUB_ALLOW` rule
grants and what the log records, and it appears nowhere in your repository: a
file is opened by whichever key its recipients name. Put the project in the
name, because one broker can serve several repositories and a name is taken
once. Creating a name that exists is refused, so a second project is never
handed the first one's key.

```yaml
creation_rules:
  - path_regex: environments/production/
    age: <production recipient>,<offline recipient>
  - path_regex: environments/preview/
    age: <preview recipient>,<offline recipient>
```

One key for everything works too. Separate keys are what let a rule give a pull
request's run the preview secrets and not production's. A person who may sign
in may use every key: the sign-in policy is the list of people, and it is not
divided by key.

### 5. Re-encrypt, with the key you still have

`sops updatekeys` opens each file to re-wrap its data key, so it is the last
thing your old age key does:

```sh
SOPS_AGE_KEY_FILE=<your keys.txt> sops updatekeys packages/infra/environments/production/secrets.yaml
SOPS_AGE_KEY_FILE=<your keys.txt> sops updatekeys packages/infra/environments/preview/secrets.yaml
```

Then check the broker opens them, with no key named:

```sh
zbc secret list --env production
```

### 6. The offline key

Generate one age key (`age-keygen`), keep its private half somewhere that is not
a laptop's disk or a CI secret (a password manager, a printed page), and list
its recipient on every rule, as above. It is how you open the files when the
broker cannot answer:

```sh
SOPS_AGE_KEY=<the offline key> zbc apply production key-broker
```

An age key named in the environment (`SOPS_AGE_KEY`, `SOPS_AGE_KEY_FILE`,
`SOPS_AGE_KEY_CMD`) is always used in place of the broker.

The offline key is also the only backup there is. The broker returns none of
its keys and keeps no copy of them: if its Durable Object is lost (the Worker
deleted or renamed, a migration that drops the class), its keys are gone, and a
file is then opened by another recipient or not at all. `zbc` prints a warning
whenever it opens a file whose every recipient is a broker key.

### 7. CI

Give the job `permissions: id-token: write` and remove `SOPS_AGE_KEY` from the
workflow and from the repository's secrets. `zbc` sees it is in a run and asks
GitHub for a token with the broker's audience (`keyBroker.audience`, by default
the URL's origin, which must equal the Worker's `GITHUB_AUDIENCE`).

### 8. Retire the old recipients

Remove the laptops' and CI's recipients from `.sops.yaml`, run `sops updatekeys`
once more with the offline key, and delete the key files. A key file that was
ever a recipient could open every version of the file in git history that it
was a recipient of, so rotate what those versions held if a machine was lost.

## Day to day

- `zbc apply`, `zbc secret get`, `zbc list`: unchanged. The first one in a
  session opens a browser to sign in; `cloudflared` keeps the sign-in until the
  application's session ends. `cloudflared` must be installed.
- `zbc secret request`, `zbc secret edit` and a module's `ctx.storeSecret`
  write the file whole, since encrypting needs only the recipients. Every
  value's ciphertext changes on such a write, and the file gets a new data key.
- Plain `sops <file>` no longer opens the file on a machine without a key. Use
  `zbc secret edit`.
- `zbc secret broker keys` lists the keys and recipients; `zbc secret broker log`
  shows who opened what.

## The root token, held here

A project that mints its Cloudflare tokens from one root token
(`cloudflare-token`, `cloudflare-stored-token`) keeps that root in
`secrets.yaml`, and several projects on one account keep several copies. The
broker can hold it instead. Nothing is handed out in its place: Cloudflare lets
no token mint another that can mint, so there is no lesser root to give. The
broker makes the minting calls itself, for a caller it can name.

1. On the Worker: `CLOUDFLARE_ACCOUNT_ID` as a var, and the root itself as a
   secret, which no apply and no file carries:

   ```sh
   bunx wrangler secret put CLOUDFLARE_ROOT_TOKEN --name <the worker's name>
   ```

   The root needs what it already had (Account API Tokens: Edit, and Zone:
   Read if a token names its zones by name).

2. In `GITHUB_ALLOW`, add `"rootToken": true` to the rule of each run that
   mints tokens. A run whose rule lacks it is refused. A signed-in person is
   not. Give that flag to a rule of its own that names the one workflow that
   applies, and put it before the repository's wider rule, since the first
   rule a run matches is the one used:

   ```json
   {
     "claims": {
       "repository": "your-org/your-repo",
       "workflow_ref": "your-org/your-repo/.github/workflows/production.yml@refs/heads/main"
     },
     "keys": ["production"],
     "rootToken": true
   }
   ```

   A rule on the repository and branch alone admits every workflow that runs
   there, and each third-party action in them.

3. In each project's `zbc.config.ts`:

   ```ts
   keyBroker: { url: 'https://keys.example.com', rootToken: 'CLOUDFLARE_ROOT_TOKEN' }
   ```

   Delete the key from `secrets.yaml`, and replace the root once every project
   has moved: the old value is in each repository's history.

During `zbc apply`, `destroy` and `run`, a module that reads that secret gets a
placeholder, and its calls to Cloudflare that carry the placeholder are sent
here and made with the root. The modules and the vendored engine are unchanged.
The broker makes the token calls of its own account (`/accounts/<id>/tokens…`)
and a zone lookup (`GET /zones`), and refuses every other path. It does not
judge what is minted: a caller admitted here can mint any token, as it could
holding the root. What it cannot do is keep the root, and each token made,
changed or deleted is a line in the log. The root is itself one of the
account's tokens, and nothing is written to that one here: rolled through the
broker, its new value would be the answer. The broker asks Cloudflare which
token the root is, and changes none if it is not told.

The secret's name set in the environment (`CLOUDFLARE_ROOT_TOKEN=…`) is taken
as the root itself and used directly, for the day the broker cannot answer. The
placeholder works only for calls made in the CLI's own process: a module that
hands the root to a program it starts needs the real one.

## Taking the storage back

The keys have no copy, but the Durable Object's storage keeps thirty days of its
own history, keys and log together.

```sh
zbc secret broker bookmark                              # the point the storage is at now
zbc secret broker restore --bookmark <bookmark> --yes   # back to exactly that point
zbc secret broker restore --to 2026-01-31T09:00:00Z --yes
```

- A restore takes back everything: every key created since the target is gone
  again and so is every log line, for every project the broker serves. A file
  encrypted to a key that is gone opens with its other recipients only.
- It prints the keys held afterwards, and a bookmark that undoes the restore.
  The restore itself is the first line of the restored log, with that bookmark.
- `--bookmark` is exact. `--to` goes to the nearest point the history marks,
  and on an object that is rarely written that can be well before the time
  asked for. Prefer a bookmark: `bookmark` prints one, and every `create-key`
  line in the log carries the bookmark of the storage with that key in it.
- A write that lands in the instant between the restore being arranged and the
  object restarting is lost, and the undo bookmark does not bring it back. Do
  not restore while something is creating a key.
- It is for a bad write or a deploy that damaged the storage. It is not a
  backup: nothing says the history outlives the Worker or its class, so the
  offline key (step 6) stays.

## Routes

| Route             | Who         | What                                                                                    |
| ----------------- | ----------- | --------------------------------------------------------------------------------------- |
| `POST /unwrap`    | person, run | `{ wrapped: [{ recipient, enc }] }`, the file's `sops.age` entries → `{ key, dataKey }` |
| `GET /keys`       | person, run | the keys the caller may use, with recipients                                            |
| `POST /keys`      | person      | `{ name }` → creates the key and returns its recipient; 409 if the name is taken        |
| `* /cloudflare/…` | person, run | Cloudflare's token routes and zone lookup, made with the root; a run needs `rootToken`   |
| `GET /log?limit=` | person      | newest unwraps, creations and refusals                                                  |
| `GET /bookmark`   | person      | the point the storage is at now                                                         |
| `POST /restore`   | person      | `{ bookmark }` or `{ at }` → `{ restored, undo }`; the whole storage goes back          |

Every route also answers under `/ci`.
