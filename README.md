# Access Trace

An interactive IAM lab for two incidents: a valid identity without permission to deploy, and a valid access token bound to a retired workload key. Run the checks, inspect verified claims, ask about a decision, and compare the result after remediation.

**ATX** and **XJWT** are demo service names. Both flows use synthetic identity data and real ES256 signatures. All checks run inside the sandbox. No GitHub Actions job, production API, or SPIRE installation is required.

## Run locally

Use Node.js 24 LTS and npm. From the repository root:

```sh
npm ci
npm test
npm run dev
```

Open **http://localhost:8787** in a regular browser window. Use the URL Wrangler prints if the port is occupied. No account, API key or database setup is required in offline mode. Chat uses deterministic explanations labeled **Rules**. For the LLM, use the next section.

In another terminal, from the same directory:

```sh
npm run smoke
```

This exercises the running Worker in a fresh cookie session, including concurrent approval, key rotation and case isolation. To use another port, run `npm run smoke -- http://localhost:8788`.

## Verify Pi without a Cloudflare account

Stop the existing process, or use the isolated fixture on its own port. In terminal 1:

```sh
npm run dev:fixture
```

In terminal 2:

```sh
npm run smoke:pi
```

Open http://localhost:8791 and ask a question. Expand **View tool calls**. The fixture returns a scripted model tool request, then the real Cloudflare PiHarness executes `inspect_decision` and supplies the result to the second model turn. This verifies integration plumbing only. The live inference check below requires a signed-in account.

## Run with Workers AI

Stop the offline process with Ctrl+C. Sign in to the Cloudflare account you want to use, then start the Worker with a remote AI binding.

```sh
npx wrangler login
npx wrangler whoami
npm run dev:ai
```

The Worker and SQLite Durable Object run locally. Chat sends the question, recent context and synthetic case evidence to Cloudflare Workers AI. Inference consumes account quota. Use sample data only. Ask **Why was the last call denied?** and look for **Workers AI** above the answer. A **Rules** answer indicates fallback. Verify the model path explicitly in another terminal:

```sh
REQUIRE_AI=1 npm run smoke
```

## Two-minute walkthrough

### ATX · GitHub workflow → enterprise OAuth access token

1. Select **ATX**. The workflow for the main branch of `acme/storefront` authenticates. The deploy API returns **403**. Expand the claims: the token only has `deploy:read`.
2. Ask **What permission is missing?** As Jordan, click **Request 15 min**. Ask **What is the approval status?** The server reads the current request separately from the last API check.
3. Switch to Sam in the same session and choose **Approve staging**. The last check still shows the previous decision until you retest.
4. Type **Check staging** in chat. The exchange issues a fresh token with `deploy:write` and the API returns **200**. Click **Check production**. The same entitlement cannot authorize a production deployment (**403**).
5. Inspect the audit trail. Refresh to verify persistence. After 15 minutes a new staging check returns **403**. Use **New case** to reset both scenarios immediately.

### XJWT · SPIFFE identity → proof-bound access token

1. Select **XJWT** and switch to Jordan. The initial checkout returns **200**. The token's `cnf.jkt` matches the public-key thumbprint of the DPoP proof.
2. Click **Rotate key**. The workload signs with v2 while the token references v1. Checkout returns **401**. Ask **Why did checkout fail after rotation?**
3. Click **Exchange token**. The replacement access token names v2. Type **Check checkout** to verify **200** and compare the two thumbprints in the trace.

Chat also accepts **Check production**. These three explicit check commands rerun probes. Model output never invokes mutations. Use the visible controls for requests, reviews and key changes.

## What the reviewer can verify

- **ATX:** After approval, select **Check staging**. One verified token is evaluated twice. The checks show staging 200 and production 403. The API validates the requested scope, repository, environment, review identities and time window.
- **XJWT:** Compare the fresh and replayed proof results before and after rotation. Repair returns fresh checkout to 200 while the replay stays at 401.
- **Evidence:** Use **Download evidence** to save a scenario JSON record. It contains recent checks, selected token claims and audit entries. Raw access tokens, private keys and typed chat messages are omitted.
- **Pi:** Ask “Compare staging and production” or “Why was a replay denied?” Expand the tool list. A reply labeled **Pi · Workers AI** requires actual inspection of the last decision. **Workers AI** alone indicates direct inference fallback. **Rules** indicates deterministic output. **Pi · Fixture** uses scripted model output.

## Deploy

The top-level Wrangler configuration targets the AI-enabled Worker. The offline environment is for local tests only. Check the target account before deploying. Choose a unique Worker name in `wrangler.jsonc` if the default name is already used in your account.

```sh
npx wrangler whoami
npm run check
npm run deploy
```

Wrangler bundles the Worker, uploads the static assets, applies the v1 and v2 SQLite Durable Object migrations, and binds CASES and AI. The first deployment may ask you to configure a workers.dev subdomain. Copy the HTTPS URL from Wrangler. No external database or model API key is needed.

```sh
REQUIRE_AI=1 npm run smoke -- https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev
```

Open that URL in a fresh browser profile and repeat both walkthroughs. For updates, rerun the tests and deploy from the same directory. Keep the existing class and migration tag. Use a new migration for future class changes. To take down the demo, disable the public route in the Workers dashboard.

## Read-only investigation

The case coordinator sends each AI question to a short-lived, SQLite-backed Investigator Durable Object. [Cloudflare PiHarness](https://developers.cloudflare.com/agents/harnesses/pi/) coordinates the tool loop with a maximum of three tool rounds. The server selects the case, scenario and evidence snapshot. The agent has four parameterless tools:

| Tool | Evidence |
| --- | --- |
| inspect_decision | Last API response, verified token claims and policy steps |
| inspect_review | Review state, grant scope and expiry |
| compare_checks | Previous and current API checks |
| verify_boundary | Paired environment or proof results |

The investigator receives no signing keys or authority to alter a grant. It disposes of its working storage after the turn. The case object retains chat context and tool names. Control actions still work if inference fails. A revision check rejects stale explanations when a reviewer acts during inference.

The top-level Worker uses both SQLite migrations in `wrangler.jsonc`. The fixture is available only through a separate local environment. The AI path allows up to 20 chat turns per case cookie with a three-second cooldown. A new cookie starts a separate budget. Set account-level traffic controls before sharing widely.

## Architecture

```text
Browser ── static HTML / JS / CSS ── Worker assets
        └─ /api/* ── Worker ── one SQLite Durable Object per session
                                ├─ ATX / XJWT signing and API checks
                                ├─ grant policy and revision checks
                                ├─ SQLite history and audit events
                                └─ PiHarness → evidence tools → Workers AI
```

| Assignment component | Implementation |
| --- | --- |
| LLM | Workers AI Llama 3.3 70B, grounded in the latest trace, request state and recent messages. See the [Pi harness](src/analyst.js) and [fallback](src/chat.js). |
| Coordination | [Worker and Durable Object](src/worker.js) recheck the revision after asynchronous operations. A synchronous transaction writes state and audit together. Two reviewers using the same revision get one success and one conflict. |
| User input | [Browser chat](public/app.js) with read-only API probes, separate action controls and two sample roles. |
| Memory | SQLite-backed storage retains 60 history entries and 100 audit events, displaying the latest 40 events. Tabs in the same browser profile share a cookie. The case is scheduled for deletion 24 hours after its last mutation. |

### Trust boundaries

- [Token services](src/tokens.js) simulate upstream GitHub and SPIRE identities. The synthetic GitHub assertion is signed and checked for issuer, audience, expiration, repository and branch. The SVID represents an already verified SPIFFE identity. The lab does not contact GitHub, validate an X.509 chain or perform node attestation.
- [Policy](src/policy.js) limits the request to one bot, repository, environment and permission. The pending request and approved grant each have a 15-minute window. Issued access tokens last at most five minutes and cannot outlive the staging grant.
- XJWT uses a real signed DPoP proof and checks method, URL, token hash, freshness, proof ID and key binding. Keys, cached access tokens and replay history are local to the object instance. After eviction or token expiry, the lab reconstructs the selected binding with synthetic credentials. The bounded replay cache is for demonstration only.
- The API trace is a snapshot of the last check. Grant state can change independently. The browser receives selected claims, never private keys or raw signed tokens.
- Jordan and Sam are selectable personas. The server rejects self-approval by persona, but one visitor can play both roles. Production would require authenticated actors, a trusted issuer, persistent replay protection and an independent audit sink.
- Each session has a chat cooldown when AI is bound. For a public demo, limit traffic and monitor inference usage. Do not enter confidential information. Chat text is saved in the case; the audit table records the operation rather than the full prompt.

## Verification and troubleshooting

- `npm test` covers issuer and audience validation, approval policy, grant expiry, proof replay, rotation and a mocked AI binding.
- `npm run check` builds the deployment without publishing it. It does not verify account permissions or live inference.
- If chat falls back to Rules, confirm you ran `npm run dev:ai` or deployed the top-level environment. Verify account access and Workers AI quota. Use `npx wrangler tail` for deployed Worker errors.
- If a second tab changes a request, review the updated case before retrying. Use the same hostname across tabs. A private browser profile starts an isolated session.
- On older Macs, verify `node -v` before installation. With nvm installed, run `nvm install` and `nvm use` in the project directory.

[Prompt history](PROMPTS.md) · [Workers AI model](https://developers.cloudflare.com/workers-ai/models/llama-3.3-70b-instruct-fp8-fast/) · [Durable Objects](https://developers.cloudflare.com/durable-objects/) · [Wrangler](https://developers.cloudflare.com/workers/wrangler/)
