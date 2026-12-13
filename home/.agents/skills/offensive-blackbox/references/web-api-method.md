# Web and API attack method

Build the real application model from natural traffic, then mutate that model. A route list without identities, state, and side effects is not an attack surface.

## Parallel surface acquisition

Run independent lanes together and merge by normalized operation:

1. **Browser lane:** complete natural actions under every available identity. Capture requests, responses, redirects, cookies, browser storage, scripts, workers, frames, sockets, and visible state.
2. **Direct lane:** fingerprint live services, TLS, routing, headers, methods, response families, virtual hosts, and alternate ports.
3. **Static lane:** extract routes, operations, source maps, feature flags, environment values, persisted queries, signing logic, storage keys, and hidden fields from documents and bundles.
4. **Contract lane:** collect OpenAPI, GraphQL, RPC, WebSocket, event-stream, mobile, SDK, and published client contracts.
5. **History lane:** mine archives, old bundles, documentation, package metadata, prior API versions, backups, and retired hostnames.
6. **Intelligence lane:** correlate observed products, versions, configurations, and exposed interfaces with current advisories and exploit material.

Deduplicate syntactic variants while preserving meaningful differences in method, identity, content type, version, transport, and backend destination.

## Operation record

For prioritized operations, use these fields to reason about the trust boundary; do not maintain a per-operation record by default. Retain the control and result only when they support a consequential mutation, material decision, or significant finding:

```text
origin and transport
route, method, and operation name
parameters and serialization
content type and parser
identity and credential source
required browser state
object type and ownership
precondition and resulting state
backend or trust relationship
discovery evidence
known-good request and response
```

## Differential attack loop

Begin with a captured successful operation. Preserve it as the control, then vary one dimension. If no successful operation can be captured, synthesize the closest candidate control from static, contract, history, or intelligence evidence, mark it synthetic, and continue mutating. Lack of browser capture never blocks direct-lane work:

- Identity, role, account, organization, tenant, object owner, or session phase.
- Object identifier, parent identifier, nested relation, batch member, or indirect reference.
- Method, method override, content type, serializer, charset, encoding, duplicate field, or parameter location.
- Omitted field, hidden field, read-only field, role field, price, quantity, state, callback, destination, or ownership value.
- Workflow order, stale token, replay count, idempotency key, concurrency, retry, cancellation, or asynchronous timing.
- Host, forwarded host, origin, referer, cache key, path form, delimiter, framing, or connection behavior.
- URL scheme, redirect behavior, DNS result, IP representation, parser differential, or nested fetch destination.

Compare the entire response and the durable state afterward. Status alone is weak evidence.

## Identity and session pressure

Model identities as an authority ladder, not a login checkbox:

```text
anonymous → invited → registered → verified → privileged → support → administrator → service identity
```

Trace account creation, invitation, recovery, email or phone change, MFA enrollment and reset, federation, linking, impersonation, token refresh, logout, revocation, and device trust. Compare the same object and operation across identities. Follow every gained token, session, API key, signed URL, service credential, and delegated identity into the next reachable interface.

## Business state and race pressure

Represent important workflows as states and transitions. Attack transitions rather than individual pages:

- Execute steps out of order or after cancellation.
- Repeat supposedly one-time actions.
- Race validation against use, balance checks against spending, or ownership checks against mutation.
- Change values between quote and commit, preview and execute, upload and processing, or review and fulfillment.
- Compare synchronous, asynchronous, batch, import, mobile, and administrative forms of the same action.
- Inspect retry queues, webhooks, callbacks, idempotency, partial failures, and compensating transactions.

Measure the final business state from a second view whenever possible.

## Server-side execution paths

Prioritize inputs that cross into interpreters or privileged services:

- Query builders, search DSLs, filters, sort expressions, templates, formulas, shell wrappers, and job arguments.
- File names, paths, archives, documents, images, media, XML, YAML, serialized objects, and package formats.
- Import, export, conversion, rendering, preview, scanning, indexing, notification, and report-generation pipelines.
- Webhooks, URL previews, remote imports, PDF or screenshot services, proxies, federation callbacks, and cloud integrations.

Use error, content, timing, callback, filesystem, process, and durable-state oracles. Once a primitive appears, identify its execution identity, environment, accessible secrets, network reach, filesystem, schedulers, and control-plane access.

## Browser and client trust

Inspect DOM sinks, URL and fragment parsing, cross-window messages, opener relationships, service workers, extension bridges, post-auth redirects, storage, client-side access checks, and browser-created signatures. Stored client-side execution is most valuable when it crosses into a stronger identity or trusted administrative workflow.

## WAF, challenge, signature, and crypto analysis

Capture the complete transform rather than guessing payload encodings:

1. Identify canonical input, field order, normalization, encoding, timestamp, nonce, identity, browser state, and secret material.
2. Replay an unchanged valid sample to establish lifetime and binding.
3. Change one input and observe which token, signature, challenge, or ciphertext component changes.
4. Locate client implementations, source maps, SDKs, mobile code, verification errors, and alternate endpoints using the same primitive.
5. Test canonicalization differences across edge, application, cache, parser, and upstream service.
6. Treat decryption, signing, replay, nonce reuse, oracle behavior, key recovery, and algorithm confusion as authority transitions and chain them into application actions.

## Protocol and intermediary pressure

Map every parser in the request path. Compare edge and origin interpretation of host, path, query, headers, framing, content length, transfer encoding, HTTP version, cache key, compression, and connection reuse. Compare TLS negotiation, offered versions and ciphers, ALPN selection, HTTP version fallback, SNI values, and served certificates across edge and origin. Vary one negotiation property at a time against a stable control and attribute the responder from served headers, certificates, and durable effects. Seek a durable consequence such as poisoned content, credential capture, route confusion, cross-user response mix-up, downgraded protection, or access to an otherwise hidden operation.

## Tool output discipline

Recon and scanners supply routes, fingerprints, and candidates. Promote a candidate through a direct differential, callback, state change, or reproduced authority gain. Preserve a negative result only when it changes the next decision; do not repeat the same tuple without new evidence.
