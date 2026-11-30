# Gemini Web for Pi

Opt-in, experimental **text chat** through `gemini.google.com` using a dedicated browser profile. The modes your account
can select in Gemini's web UI appear as `gemini-web/<mode>` in Pi. No API key, Antigravity, OpenAI proxy, or
`chrome-devtools` CLI required.

Use only if your organization allows browser automation and sending the selected content to Gemini. **Gemini can save
the full prompt and replayed conversation in account history.** Google
[doesn't offer Temporary Chat to work or school accounts](https://support.google.com/gemini/answer/13275745?co=GENIE.Platform%3DDesktop&hl=en).
The adapter won't submit anything unless you explicitly set `PI_GEMINI_WEB_ALLOW_SAVED_CHATS=1`.

## Install and sign in

Run from this extension directory with Node 22.19+ and Pi 1.7.0:

```sh
npm ci --omit=dev --ignore-scripts --registry=https://registry.npmjs.org/
npx playwright install chromium
node cli.ts login
```

On Linux, install the [Playwright system dependencies](https://playwright.dev/docs/browsers#install-system-dependencies)
with `npx playwright install --with-deps chromium` instead of the install command above, or have the host administrator
provision them. Use a non-root user on a host where Chrome's sandbox is supported. If Okta requires managed Chrome, set
`PI_GEMINI_WEB_BROWSER` to the absolute path of your approved Chrome executable before running both the login and Pi.

`login` opens a normal browser with a separate profile, without attaching Playwright or opening a debugger port. Sign in
to Gemini and finish Okta/MFA in the browser. Confirm you see the workspace's Gemini composer and model picker, then
**quit the browser**. The command then reopens the same profile headlessly and caches the selectable mode names and IDs.
Use `node cli.ts models` to refresh them without signing in again. Restart Pi after refreshing (or `/reload` if loading
from a discovered extension directory).

### Linux host without a desktop

Use an organization-approved temporary remote desktop or SSH-forwarded display on that **same Linux host**, under the
same user that will run Pi. For example, on a host configured for trusted X11 forwarding, `ssh -Y user@host` from a
workstation with an X server provides a display; run `node cli.ts login` in that SSH shell. For a remote desktop, use an
approved secured connection or a loopback listener tunneled over SSH, never a public VNC or DevTools port.

After sign-in the display is no longer required. Keep the profile, browser choice, OS keyring, and user the same; sign
in independently on each host. The profile lives in `~/.pi/gemini-web/browser-profile` by default. Do not copy it or
export cookies between machines. Gemini Web doesn't expose a device-code grant for this session. If Okta won't trust the
Linux host/browser or the required MFA can't be completed remotely, stop and ask your administrator for an approved
access path. `PI_GEMINI_WEB_HEADED=1` can run the post-login browser visibly for troubleshooting on an allowed display;
it does not change any SSO requirements.

## Select and use a model

```sh
pi --no-extensions -e ./index.ts --list-models gemini-web

# Replace the ID below with one returned by --list-models.
PI_GEMINI_WEB_ALLOW_SAVED_CHATS=1 pi --no-extensions -e ./index.ts \
  --model gemini-web/pro --no-tools --no-mcp --no-skills --no-context-files --no-session \
  --system-prompt 'You are a concise assistant.' -p 'Reply with pong.'
```

Drop `-p` and the sample prompt for an interactive session. Use `/model` to switch browser modes. The adapter checks
that the selected mode is still offered and confirms it in the picker before submitting; it won't silently pick another
mode. The label describes what the browser selected, not a guarantee of Google's backend routing. To load the extension
automatically, add the absolute path to `index.ts` to Pi's `extensions` setting. It's not installed by the buildout's
default installer.

## Limits and troubleshooting

- **Browser UI, not an API.** The English UI selectors are experimental. No native token streaming, tools, image input,
  reasoning controls, or usage metrics. The adapter returns finished text only. Pi's token counts and cost are zero
  because the UI doesn't report them. Its displayed context/output sizes are local budgeting estimates.
- **Fresh web chat every turn.** The current Pi text transcript and system instructions are replayed as one prompt (64
  kB limit), and each request can create a separate saved chat. Use a fresh Pi session when switching from an agent
  conversation with tool/image history. `--no-session` controls local Pi storage only, not Google history.
- **One browser process per profile.** Close the dedicated sign-in browser before starting Pi; don't run concurrent
  Gemini calls against it. To use a different account on the same machine, set `PI_GEMINI_WEB_HOME` to a different
  private directory outside your repo and repeat login there.
- **SSO expired / no modes:** rerun `node cli.ts login` on the affected host. If headless discovery fails, compare a
  headed run with `PI_GEMINI_WEB_HEADED=1 node cli.ts models`. Stop if access is denied by policy. Do not bypass it.
- The extension does not export credentials or record screenshots, request traces, or browser errors with prompt data.
  Other Pi extensions may log prompts; the examples disable their discovery. To sign out, use the dedicated browser's
  normal sign-out or remove its private profile and model cache with the browser closed.

## Development

Use `npm ci --ignore-scripts` (without `--omit=dev`), install Chromium, then run `npm run typecheck` and `npm test`.
Tests route a fake Gemini page entirely locally; real Google/Okta login must be tested interactively on each host.
